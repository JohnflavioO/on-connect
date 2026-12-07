import {
  BUTTONS_LIMITS,
  LIST_LIMITS,
  CompatSessionError,
  MessageRejectedError,
  MetaSignupError,
  attachMetaToSession,
  checkWebhookUrl,
  createOutboundMessage,
  deleteCompatSession,
  findCompatSession,
  findMessage,
  generateWhatsappMessageId,
  QR_TTL_SECONDS,
  setCompatWebhook,
  upsertCompatSession,
  withClientTransaction,
  type ApiKeyAuthenticator,
  type CompatSession,
  type DatabasePool,
  type OutboundContent,
  type SecretBox,
  type SessionGateway,
} from "@on-connect/core";
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { principalOf } from "../plugins/api-key-auth.js";

/**
 * D-API compatible routes (`/compat/dapi/api/v1`), so an integrator built on
 * D-API (Tendi) switches by changing its base URL and key. Only the session
 * routes that integrator uses are implemented; responses follow the D-API
 * envelope: `{ success, ... }` on success, `{ success: false, error,
 * statusCode }` on failure, with error texts its client matches on
 * ("Session not found", "QR code not available").
 *
 * Underneath, everything goes through the native, client-scoped repositories:
 * the API key alone decides the client, and another client's session is
 * "Session not found".
 */

export interface DapiCompatRouteOptions {
  authenticator: ApiKeyAuthenticator;
  db: DatabasePool;
  sessions: SessionGateway;
  webhookSecrets: SecretBox;
  /** How long a send waits for its outcome before answering "queued". */
  sendWaitMs?: number;
}

const SESSION_ID = "^[A-Za-z0-9._-]{1,100}$";

const sessionParams = {
  type: "object",
  required: ["sessionId"],
  additionalProperties: false,
  properties: { sessionId: { type: "string", pattern: SESSION_ID } },
} as const;

type Params = { sessionId: string };

/** D-API status words. Its clients treat anything not final as "pending". */
function dapiStatus(status: CompatSession["status"]): string {
  if (status === "pending") return "connecting";
  return status;
}

function fail(reply: FastifyReply, statusCode: number, error: string): FastifyReply {
  return reply.code(statusCode).send({ success: false, error, statusCode });
}

const URL_ERRORS = {
  invalid_url: "webhookUrl is not a valid URL",
  https_required: "webhookUrl must use https",
  credentials_not_allowed: "webhookUrl must not contain a user name or password",
  too_long: "webhookUrl is longer than 2048 characters",
  private_address: "webhookUrl must point to a public internet host",
} as const;

const META_SIGNUP_ERRORS: Record<MetaSignupError["reason"], [number, string]> = {
  session_in_use: [409, "The session already has a connection; send replace: true to switch it to the official number"],
  number_in_use: [409, "This phone number is already connected"],
  tenant_inactive: [403, "Session is suspended"],
};

/** Cuts a text to Meta's limit at a word, with an ellipsis (button titles, list rows and so on). */
export function cutText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const room = clean.slice(0, max - 1);
  const atWord = room.lastIndexOf(" ");
  return `${(atWord >= 8 ? room.slice(0, atWord) : room).trimEnd()}…`;
}

/** Meta caps a reply button title at 20 characters: a longer one is cut at a word, with an ellipsis. */
export function shortTitle(title: string): string {
  return cutText(title, BUTTONS_LIMITS.maxTitle);
}

const SEND_ERRORS: Record<MessageRejectedError["reason"], [number, string]> = {
  connection_not_found: [404, "Session not found"],
  connection_not_ready: [400, "Session is not connected"],
  tenant_inactive: [403, "Session is suspended"],
  buttons_not_supported: [422, "Buttons and lists are only available on official (Meta) sessions"],
  template_not_supported: [422, "WhatsApp templates are only available on official (Meta) sessions"],
};

const COMPAT_ERRORS: Record<CompatSessionError["reason"], [number, string]> = {
  tenant_inactive: [409, "Session is suspended"],
  limit_reached: [409, "Session limit reached for this sessionId"],
  webhook_limit_reached: [409, "Webhook limit reached"],
};

export const dapiCompatRoutes: FastifyPluginAsync<DapiCompatRouteOptions> = async (app, options) => {
  const { authenticator, db, sessions, webhookSecrets } = options;
  const sendWaitMs = options.sendWaitMs ?? 10_000;

  app.decorateRequest("principal", null);

  // D-API sends the key bare (`Authorization: <key>`); a Bearer prefix is
  // accepted too. Query strings and bodies are never read for credentials.
  app.addHook("onRequest", async (request, reply) => {
    const header = request.headers.authorization;
    const token = typeof header === "string" ? header.trim().replace(/^Bearer\s+/i, "") : undefined;
    const result = await authenticator.authenticate(token);
    if (!result.ok) {
      request.log.info({ authFailure: result.reason }, "api key rejected");
      return fail(reply, 401, "Unauthorized");
    }
    request.principal = result.principal;
    return undefined;
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = typeof error.statusCode === "number" && error.statusCode >= 400
      ? error.statusCode
      : 500;
    if (status >= 500) {
      request.log.error({ err: error }, "compat request failed");
      return fail(reply, status, "Internal server error");
    }
    return fail(reply, status, error.message);
  });

  const load = (request: FastifyRequest, sessionId: string) =>
    withClientTransaction(db, principalOf(request), (tx) => findCompatSession(tx, sessionId));

  const notFound = (reply: FastifyReply) => fail(reply, 404, "Session not found");

  /**
   * Extra fields (D-API clients ignore unknown ones): whether the session is
   * an official Meta Cloud API number, which has no QR and is linked at Meta.
   */
  const connectionKind = (session: CompatSession) => ({
    provider: session.provider,
    connectionType: session.provider === "meta_cloud" ? "official" : "unofficial",
  });

  const badWebhook = (reply: FastifyReply, url: string) => {
    const issue = checkWebhookUrl(url);
    return issue ? fail(reply, 400, URL_ERRORS[issue]) : null;
  };

  app.post<{ Body: { sessionId: string; connectionMode?: string; webhookUrl?: string } }>(
    "/sessions",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId"],
          properties: {
            sessionId: { type: "string", pattern: SESSION_ID },
            connectionMode: { type: "string", enum: ["qr", "pair"] },
            webhookUrl: { type: "string", maxLength: 2048 },
          },
        },
      },
    },
    async (request, reply) => {
      const { sessionId, connectionMode, webhookUrl } = request.body;
      if (connectionMode === "pair") {
        return fail(reply, 400, "connectionMode pair is not supported yet; use qr");
      }
      if (webhookUrl !== undefined) {
        const rejected = badWebhook(reply, webhookUrl);
        if (rejected) return rejected;
      }
      const principal = principalOf(request);
      let session: CompatSession;
      let created: boolean;
      try {
        ({ session, created } = await withClientTransaction(db, principal, async (tx) => {
          const result = await upsertCompatSession(tx, principal, sessionId);
          if (webhookUrl !== undefined) await setCompatWebhook(tx, principal, webhookSecrets, webhookUrl);
          return result;
        }));
      } catch (error) {
        if (error instanceof CompatSessionError) {
          const [status, message] = COMPAT_ERRORS[error.reason];
          return fail(reply, status, message);
        }
        throw error;
      }
      if (session.status !== "connected") await sessions.start(session.connectionId);
      return {
        success: true,
        sessionId,
        status: session.status === "connected" ? "connected" : "connecting",
        message: created ? "Session created" : "Session already exists; started",
        ...connectionKind(session),
      };
    },
  );

  app.get<{ Params: Params }>(
    "/sessions/:sessionId",
    { schema: { params: sessionParams } },
    async (request, reply) => {
      const session = await load(request, request.params.sessionId);
      if (!session) return notFound(reply);
      return {
        success: true,
        data: {
          sessionId: session.sessionId,
          status: dapiStatus(session.status),
          statusReason: session.statusReason,
          phone: session.phone,
          phoneNumber: session.phone,
          displayName: session.displayName,
          ...connectionKind(session),
        },
      };
    },
  );

  app.get<{ Params: Params }>(
    "/sessions/:sessionId/connect",
    { schema: { params: sessionParams } },
    async (request, reply) => {
      const session = await load(request, request.params.sessionId);
      if (!session) return notFound(reply);
      if (session.status !== "connected") await sessions.start(session.connectionId);
      return {
        success: true,
        sessionId: session.sessionId,
        status: session.status === "connected" ? "connected" : "connecting",
      };
    },
  );

  app.get<{ Params: Params }>(
    "/sessions/:sessionId/qr",
    { schema: { params: sessionParams } },
    async (request, reply) => {
      const session = await load(request, request.params.sessionId);
      if (!session) return notFound(reply);
      if (session.status === "connected" || session.provider === "meta_cloud") {
        return {
          success: true,
          data: {
            sessionId: session.sessionId, status: dapiStatus(session.status), qrCode: null, qrCodeImage: null,
            ...connectionKind(session),
          },
        };
      }
      const qr = await sessions.currentQr(session.connectionId);
      if (!qr) return fail(reply, 404, "QR code not available");
      return {
        success: true,
        data: {
          sessionId: session.sessionId,
          status: "connecting",
          qrCode: qr,
          qrCodeImage: await QRCode.toDataURL(qr, { margin: 1, width: 320 }),
          qrCodeUpdatedAt: null,
          maxAgeSeconds: QR_TTL_SECONDS,
        },
      };
    },
  );

  app.post<{ Params: Params }>(
    "/sessions/:sessionId/disconnect",
    { schema: { params: sessionParams } },
    async (request, reply) => {
      const session = await load(request, request.params.sessionId);
      if (!session) return notFound(reply);
      // The sessions process logs the number out and records "disconnected";
      // the session stays, so /connect shows a new QR.
      await sessions.logout(session.connectionId);
      return { success: true, sessionId: session.sessionId, status: "disconnected" };
    },
  );

  // Explicit, tenant-scoped switch. Never mutate a Meta connection into a QR connection:
  // retire it and create a fresh WhatsApp Web connection with the same public sessionId.
  // The transaction rolls back entirely if the new connection cannot be created.
  app.post<{ Params: Params }>(
    "/sessions/:sessionId/switch-to-qr",
    { schema: { params: sessionParams } },
    async (request, reply) => {
      const principal = principalOf(request);
      let switched: { oldId: string; newId: string } | null;
      try {
        switched = await withClientTransaction(db, principal, async (tx) => {
          await tx.query(
            "SELECT pg_advisory_xact_lock(hashtext('compat_session:' || onconnect.current_client_id()::text || ':' || $1))",
            [request.params.sessionId],
          );
          const current = await findCompatSession(tx, request.params.sessionId);
          if (!current) return null;
          if (current.provider !== "meta_cloud" || current.status !== "disconnected") {
            return { oldId: "", newId: "" };
          }
          const retired = await deleteCompatSession(tx, principal, request.params.sessionId);
          if (!retired) throw new Error("Could not retire official connection");
          const { session } = await upsertCompatSession(tx, principal, request.params.sessionId);
          if (session.provider !== "whatsapp_web") throw new Error("QR session was not created");
          return { oldId: retired, newId: session.connectionId };
        });
      } catch (error) {
        if (error instanceof CompatSessionError) {
          const [status, message] = COMPAT_ERRORS[error.reason];
          return fail(reply, status, message);
        }
        throw error;
      }
      if (!switched) return notFound(reply);
      if (!switched.oldId) return fail(reply, 409, "Disconnect the official Meta session before switching to QR");
      // After commit: stop any old process; do not remove the WABA or Meta number.
      await sessions.logout(switched.oldId);
      await sessions.start(switched.newId);
      return { success: true, sessionId: request.params.sessionId, status: "connecting",
        provider: "whatsapp_web", connectionType: "unofficial" };
    },
  );

  app.delete<{ Params: Params }>(
    "/sessions/:sessionId",
    { schema: { params: sessionParams } },
    async (request, reply) => {
      const principal = principalOf(request);
      const connectionId = await withClientTransaction(db, principal, (tx) =>
        deleteCompatSession(tx, principal, request.params.sessionId));
      if (!connectionId) return notFound(reply);
      await sessions.logout(connectionId);
      return { success: true, sessionId: request.params.sessionId };
    },
  );

  app.post<{ Params: Params; Body: { webhookUrl: string } }>(
    "/sessions/:sessionId/webhook",
    {
      schema: {
        params: sessionParams,
        body: {
          type: "object",
          required: ["webhookUrl"],
          properties: { webhookUrl: { type: "string", maxLength: 2048 } },
        },
      },
    },
    async (request, reply) => {
      const rejected = badWebhook(reply, request.body.webhookUrl);
      if (rejected) return rejected;
      const principal = principalOf(request);
      let found: boolean;
      try {
        found = await withClientTransaction(db, principal, async (tx) => {
          if (!(await findCompatSession(tx, request.params.sessionId))) return false;
          await setCompatWebhook(tx, principal, webhookSecrets, request.body.webhookUrl);
          return true;
        });
      } catch (error) {
        if (error instanceof CompatSessionError) {
          const [status, message] = COMPAT_ERRORS[error.reason];
          return fail(reply, status, message);
        }
        throw error;
      }
      if (!found) return notFound(reply);
      return { success: true, sessionId: request.params.sessionId };
    },
  );

  /**
   * Meta Embedded Signup finished in the integrator's page: the official
   * number becomes this session's connection. Not part of D-API (an On
   * Connect extension on the same session). The code goes straight to the
   * sessions process, which swaps it for the customer's token and onboards
   * the number; this call waits for that outcome.
   */
  app.post<{ Params: Params; Body: { code: string; wabaId: string; phoneNumberId: string; replace?: boolean } }>(
    "/sessions/:sessionId/meta-signup",
    {
      schema: {
        params: sessionParams,
        body: {
          type: "object",
          required: ["code", "wabaId", "phoneNumberId"],
          additionalProperties: false,
          properties: {
            code: { type: "string", minLength: 10, maxLength: 4096 },
            wabaId: { type: "string", pattern: "^[0-9]{5,30}$" },
            phoneNumberId: { type: "string", pattern: "^[0-9]{5,30}$" },
            replace: { type: "boolean" },
          },
        },
      },
    },
    async (request, reply) => {
      const { sessionId } = request.params;
      const { code, wabaId, phoneNumberId } = request.body;
      const principal = principalOf(request);
      let attached: { connectionId: string; replaced: string[] };
      try {
        attached = await withClientTransaction(db, principal, (tx) =>
          attachMetaToSession(tx, principal, sessionId, { phoneNumberId, wabaId, replace: request.body.replace === true }));
      } catch (error) {
        if (error instanceof MetaSignupError) {
          const [status, message] = META_SIGNUP_ERRORS[error.reason];
          return fail(reply, status, message);
        }
        throw error;
      }
      // The replaced WhatsApp Web number leaves, as when a session is deleted.
      for (const id of attached.replaced) await sessions.logout(id);
      const outcome = await sessions.completeMetaSignup(attached.connectionId, code);
      if (!outcome) {
        return fail(reply, 504, "Meta onboarding is still running; check the session status in a minute");
      }
      if (!outcome.ok) {
        request.log.warn({ sessionId, code: outcome.error }, "meta signup failed");
        return reply.code(502).send({
          success: false, error: `Meta onboarding failed (${outcome.error})`, statusCode: 502, sessionId,
        });
      }
      const session = await load(request, sessionId);
      return {
        success: true,
        sessionId,
        status: session ? dapiStatus(session.status) : "connecting",
        provider: "meta_cloud",
        connectionType: "official",
      };
    },
  );

  /**
   * D-API answers a send with the WhatsApp message id, which its client keeps
   * to match "delivered"/"read" later. The id is generated here and stored
   * with the message, so the sessions process sends under that same id. The
   * call waits briefly for the real outcome: a fast failure is reported as
   * an error; a send still queued (session reconnecting) is accepted and
   * retried in the background, as the native API does.
   */
  const send = async (
    request: FastifyRequest,
    reply: FastifyReply,
    sessionId: string,
    rawTo: string,
    content: OutboundContent,
  ) => {
    const to = rawTo.split("@")[0]?.replace(/\D/g, "") ?? "";
    if (!/^[0-9]{8,15}$/.test(to)) return fail(reply, 400, "to must be a phone number with country code");
    if (content.type === "image" || content.type === "video" || content.type === "audio" || content.type === "document") {
      const issue = checkWebhookUrl(content.url);
      if (issue) return fail(reply, 400, "media URL must be a public https URL");
    }
    {
      const principal = principalOf(request);
      const providerMessageId = generateWhatsappMessageId();
      let messageId: string;
      try {
        messageId = await withClientTransaction(db, principal, async (tx) => {
          const session = await findCompatSession(tx, sessionId);
          if (!session) throw new MessageRejectedError("connection_not_found");
          const message = await createOutboundMessage(tx, {
            connectionId: session.connectionId,
            to,
            content,
            providerMessageId,
          });
          return message.id;
        });
      } catch (error) {
        if (error instanceof MessageRejectedError) {
          const [status, message] = SEND_ERRORS[error.reason];
          return fail(reply, status, message);
        }
        throw error;
      }
      try {
        await sessions.dispatchMessage(messageId);
      } catch (error) {
        // Stored with its outbox job: the sessions process replays it.
        request.log.error({ messageId, err: error }, "failed to dispatch outbound message");
      }

      // Media is downloaded and uploaded to WhatsApp first: give it longer.
      const deadline = Date.now() + (content.type === "text" ? sendWaitMs : sendWaitMs * 2.5);
      let status = "queued";
      let errorCode: string | null = null;
      // WhatsApp Web sends under the id generated above; Meta assigns its own
      // (wamid) when it accepts, and statuses arrive under that one.
      let sentId = providerMessageId;
      while (Date.now() < deadline) {
        const current = await withClientTransaction(db, principal, (tx) => findMessage(tx, messageId));
        status = current?.status ?? status;
        errorCode = current?.errorCode ?? null;
        sentId = current?.providerMessageId ?? sentId;
        if (status !== "queued" && status !== "sending") break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (status === "failed") {
        return reply.code(502).send({
          success: false,
          error: `Message could not be sent (${errorCode ?? "send_failed"})`,
          statusCode: 502,
          messageId: sentId,
        });
      }
      const key = { id: sentId, remoteJid: `${to}@s.whatsapp.net`, fromMe: true };
      return {
        success: true,
        messageId: sentId,
        status,
        data: { messageId: sentId, id: sentId, key, status },
      };
    }
  };

  const sendSchema = (required: string[], properties: Record<string, object>) => ({
    schema: {
      body: {
        type: "object",
        required: ["sessionId", "to", ...required],
        properties: {
          sessionId: { type: "string", pattern: SESSION_ID },
          to: { type: "string", minLength: 8, maxLength: 64 },
          caption: { type: ["string", "null"], maxLength: 4096 },
          ...properties,
        },
      },
    },
  });
  const MEDIA_URL = { type: "string", minLength: 9, maxLength: 4096 };

  type SendBody = { sessionId: string; to: string; caption?: string | null };

  app.get<{ Params: Params }>(
    "/sessions/:sessionId/templates",
    { schema: { params: sessionParams } },
    async (request, reply) => {
      const session = await load(request, request.params.sessionId);
      if (!session) return notFound(reply);
      if (session.provider !== "meta_cloud") return fail(reply, 422, "WhatsApp templates are only available on official (Meta) sessions");
      try {
        const templates = await sessions.listMetaTemplates(session.connectionId);
        if (!templates) return await fail(reply, 504, "Meta template catalog request timed out");
        return { success: true, sessionId: session.sessionId, data: { templates } };
      } catch (error) {
        request.log.warn({ sessionId: session.sessionId, err: error }, "Meta template catalog request failed");
        return fail(reply, 502, error instanceof Error ? error.message.slice(0, 300) : "Could not read Meta templates");
      }
    },
  );

  app.post<{
    Body: SendBody & { templateName: string; language: string; components?: Array<Record<string, unknown>> };
  }>(
    "/messages/send/template",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId", "to", "templateName", "language"],
          additionalProperties: false,
          properties: {
            sessionId: { type: "string", pattern: SESSION_ID },
            to: { type: "string", minLength: 8, maxLength: 64 },
            templateName: { type: "string", pattern: "^[a-z0-9_]{1,512}$" },
            language: { type: "string", pattern: "^[a-z]{2}_[A-Z]{2}$" },
            components: { type: "array", maxItems: 10, items: { type: "object", additionalProperties: true } },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await load(request, request.body.sessionId);
      if (!session) return notFound(reply);
      if (session.provider !== "meta_cloud") return fail(reply, 422, "WhatsApp templates are only available on official (Meta) sessions");
      let templates;
      try {
        templates = await sessions.listMetaTemplates(session.connectionId);
      } catch (error) {
        request.log.warn({ sessionId: session.sessionId, err: error }, "Meta template approval check failed");
        return fail(reply, 502, "Could not verify template approval with Meta");
      }
      if (!templates) return fail(reply, 504, "Meta template approval check timed out");
      const approved = templates.some(template => template.name === request.body.templateName &&
        template.language === request.body.language && template.status === "APPROVED");
      if (!approved) return fail(reply, 409, "Template is not approved for this WhatsApp Business Account");
      return send(request, reply, request.body.sessionId, request.body.to, {
        type: "template",
        name: request.body.templateName,
        language: request.body.language,
        ...(request.body.components?.length ? { components: request.body.components } : {}),
      });
    },
  );

  app.post<{ Body: SendBody & { text: string } }>(
    "/messages/send/text",
    sendSchema(["text"], { text: { type: "string", minLength: 1, maxLength: 4096 } }),
    async (request, reply) => send(request, reply, request.body.sessionId, request.body.to,
      { type: "text", text: request.body.text }),
  );

  app.post<{ Body: SendBody & { image: string } }>(
    "/messages/send/image",
    sendSchema(["image"], { image: MEDIA_URL }),
    async (request, reply) => send(request, reply, request.body.sessionId, request.body.to,
      { type: "image", url: request.body.image, caption: request.body.caption ?? null }),
  );

  app.post<{ Body: SendBody & { video: string } }>(
    "/messages/send/video",
    sendSchema(["video"], { video: MEDIA_URL }),
    async (request, reply) => send(request, reply, request.body.sessionId, request.body.to,
      { type: "video", url: request.body.video, caption: request.body.caption ?? null }),
  );

  app.post<{ Body: SendBody & { audio: string; ptt?: boolean } }>(
    "/messages/send/audio",
    sendSchema(["audio"], { audio: MEDIA_URL, ptt: { type: "boolean" } }),
    async (request, reply) => send(request, reply, request.body.sessionId, request.body.to,
      { type: "audio", url: request.body.audio, voice: request.body.ptt === true }),
  );

  app.post<{ Body: SendBody & { document: string; fileName?: string; mimetype?: string } }>(
    "/messages/send/document",
    sendSchema(["document"], {
      document: MEDIA_URL,
      fileName: { type: "string", maxLength: 255 },
      mimetype: { type: "string", maxLength: 255 },
    }),
    async (request, reply) => send(request, reply, request.body.sessionId, request.body.to, {
      type: "document",
      url: request.body.document,
      fileName: request.body.fileName ?? null,
      mimetype: request.body.mimetype ?? null,
      caption: request.body.caption ?? null,
    }),
  );

  /**
   * Reply buttons (D-API `interactive/send/nativeflow`, quick_reply buttons). Sent as Meta interactive
   * reply buttons on official sessions; WhatsApp Web sessions answer 422 so the integrator falls back
   * to plain text with numbered options.
   */
  app.post<{ Body: SendBody & { body: string; buttons: Array<{ type?: string; id: string; title: string }> } }>(
    "/interactive/send/nativeflow",
    sendSchema(["body", "buttons"], {
      body: { type: "string", minLength: 1, maxLength: BUTTONS_LIMITS.maxText },
      buttons: {
        type: "array",
        minItems: 1,
        maxItems: BUTTONS_LIMITS.maxButtons,
        items: {
          type: "object",
          required: ["id", "title"],
          properties: {
            type: { type: "string", enum: ["quick_reply"] },
            id: { type: "string", minLength: 1, maxLength: BUTTONS_LIMITS.maxId },
            title: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    }),
    async (request, reply) => send(request, reply, request.body.sessionId, request.body.to, {
      type: "buttons",
      text: request.body.body,
      buttons: request.body.buttons.map(button => ({ id: button.id, title: shortTitle(button.title) })),
    }),
  );

  /**
   * List message (D-API `interactive/send/list`): a button that opens the rows to pick one. Sent as a
   * Meta interactive list on official sessions (up to 10 rows in all, row title cut at 24 characters);
   * WhatsApp Web sessions answer 422 so the integrator falls back to plain text with the options.
   * The customer's pick comes back as an inbound message with the row title.
   */
  app.post<{ Body: SendBody & {
    title?: string | null;
    description: string;
    buttonText: string;
    footerText?: string | null;
    sections: Array<{ title?: string | null; rows: Array<{ rowId: string; title: string; description?: string | null }> }>;
  } }>(
    "/interactive/send/list",
    sendSchema(["description", "buttonText", "sections"], {
      title: { type: ["string", "null"], maxLength: 200 },
      description: { type: "string", minLength: 1, maxLength: LIST_LIMITS.maxText },
      buttonText: { type: "string", minLength: 1, maxLength: 200 },
      footerText: { type: ["string", "null"], maxLength: 200 },
      sections: {
        type: "array",
        minItems: 1,
        maxItems: LIST_LIMITS.maxSections,
        items: {
          type: "object",
          required: ["rows"],
          properties: {
            title: { type: ["string", "null"], maxLength: 200 },
            rows: {
              type: "array",
              minItems: 1,
              maxItems: LIST_LIMITS.maxRows,
              items: {
                type: "object",
                required: ["rowId", "title"],
                properties: {
                  rowId: { type: "string", minLength: 1, maxLength: LIST_LIMITS.maxId },
                  title: { type: "string", minLength: 1, maxLength: 200 },
                  description: { type: ["string", "null"], maxLength: 500 },
                },
              },
            },
          },
        },
      },
    }),
    async (request, reply) => {
      const body = request.body;
      const rows = body.sections.reduce((total, section) => total + section.rows.length, 0);
      if (rows > LIST_LIMITS.maxRows) return fail(reply, 400, `a list has at most ${LIST_LIMITS.maxRows} rows in all sections`);
      return send(request, reply, body.sessionId, body.to, {
        type: "list",
        text: body.description,
        buttonText: cutText(body.buttonText, LIST_LIMITS.maxButtonText),
        header: body.title ? cutText(body.title, LIST_LIMITS.maxHeader) : null,
        footer: body.footerText ? cutText(body.footerText, LIST_LIMITS.maxFooter) : null,
        sections: body.sections.map(section => ({
          title: section.title ? cutText(section.title, LIST_LIMITS.maxSectionTitle) : null,
          rows: section.rows.map(row => ({
            id: row.rowId,
            title: cutText(row.title, LIST_LIMITS.maxRowTitle),
            description: row.description ? cutText(row.description, LIST_LIMITS.maxRowDescription) : null,
          })),
        })),
      });
    },
  );

  /**
   * The contact's WhatsApp profile picture, asked of the session's socket.
   * `profilePictureUrl` is null when the contact hides or has no picture.
   */
  app.get<{ Params: { phone: string }; Querystring: { sessionId: string } }>(
    "/contacts/:phone/avatar",
    {
      schema: {
        params: {
          type: "object",
          required: ["phone"],
          properties: { phone: { type: "string", pattern: "^[0-9]{8,15}$" } },
        },
        querystring: {
          type: "object",
          required: ["sessionId"],
          properties: { sessionId: { type: "string", pattern: SESSION_ID } },
        },
      },
    },
    async (request, reply) => {
      const session = await load(request, request.query.sessionId);
      if (!session) return notFound(reply);
      if (session.status !== "connected") return fail(reply, 400, "Session is not connected");
      const url = await sessions.requestProfilePicture(session.connectionId, request.params.phone);
      if (url === undefined) return fail(reply, 504, "Profile picture lookup timed out");
      return { success: true, data: { profilePictureUrl: url, url } };
    },
  );

  // Per-event toggles are accepted for compatibility; the events sent are the
  // ones this layer supports (DAPI_COMPAT_EVENTS).
  app.post<{ Params: Params }>(
    "/sessions/:sessionId/webhook-config",
    { schema: { params: sessionParams, body: { type: "object" } } },
    async (request, reply) => {
      const session = await load(request, request.params.sessionId);
      if (!session) return notFound(reply);
      return { success: true, sessionId: session.sessionId };
    },
  );
};
