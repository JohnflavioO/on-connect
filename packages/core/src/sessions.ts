import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { DEFAULT_JOB_OPTIONS, QUEUE_NAMES, QUEUE_PREFIX, type OutboundJob } from "./queues.js";
import type { RedisClient } from "./redis.js";

/**
 * Contract between the API (producer) and the sessions process (owner of the
 * WhatsApp Web sockets). Commands travel through a BullMQ queue; the short
 * lived outputs a socket produces (QR codes, pairing codes) are written to
 * Redis with a TTL and read back by the API. Durable state lives in Postgres.
 */

export type SessionCommand =
  | { type: "start"; connectionId: string }
  | { type: "logout"; connectionId: string }
  | { type: "pairing-code"; connectionId: string; phoneNumber: string }
  | { type: "profile-picture"; connectionId: string; phoneNumber: string; requestId: string }
  /** Meta Embedded Signup: the code (valid 5 minutes, single use) to finish onboarding. */
  | { type: "meta-signup"; connectionId: string; code: string; requestId: string }
  | { type: "meta-templates"; connectionId: string; requestId: string };

const KEY_PREFIX = `${QUEUE_PREFIX}:wa`;

export const sessionKeys = {
  /** Current QR payload while the connection waits to be scanned. */
  qr: (connectionId: string) => `${KEY_PREFIX}:qr:${connectionId}`,
  /** Pairing code produced on request, read once by the API. */
  pairingCode: (connectionId: string) => `${KEY_PREFIX}:pairing:${connectionId}`,
  /** Answer to one profile-picture request: the URL, or "" when there is none. */
  profilePicture: (requestId: string) => `${KEY_PREFIX}:avatar:${requestId}`,
  /** Hash with the encrypted WhatsApp Web auth state of one connection. */
  authState: (connectionId: string) => `${KEY_PREFIX}:auth:${connectionId}`,
  /** Outcome of one Meta signup: "ok" or "error:<code>". */
  metaSignup: (requestId: string) => `${KEY_PREFIX}:meta-signup:${requestId}`,
  /** Short-lived answer to a Meta template catalog read. */
  metaTemplates: (requestId: string) => `${KEY_PREFIX}:meta-templates:${requestId}`,
} as const;

/** WhatsApp rotates the QR roughly every 20 seconds. */
export const QR_TTL_SECONDS = 60;
export const PAIRING_CODE_TTL_SECONDS = 120;

/** What the API needs from the sessions process. */
export type MetaTemplateRecord = {
  id: string;
  name: string;
  status: string;
  category: string;
  language: string;
  components: Array<Record<string, unknown>>;
  parameter_format?: string | null;
  quality_score?: Record<string, unknown> | null;
  message_send_ttl_seconds?: number | null;
  last_updated_time?: string | null;
};

export interface SessionGateway {
  start(connectionId: string): Promise<void>;
  logout(connectionId: string): Promise<void>;
  currentQr(connectionId: string): Promise<string | null>;
  /** Asks the socket for a pairing code and waits for it. Null on timeout. */
  requestPairingCode(connectionId: string, phoneNumber: string): Promise<string | null>;
  /**
   * Asks the connection's socket for a contact's profile picture. The URL,
   * null when the contact shows none, undefined when no answer came in time.
   */
  requestProfilePicture(
    connectionId: string,
    phoneNumber: string,
    timeoutMs?: number,
  ): Promise<string | null | undefined>;
  /**
   * Hands a stored outbound message to the sessions process. The job id is
   * the message id, so a replay from the outbox never sends twice.
   */
  dispatchMessage(messageId: string): Promise<void>;
  /**
   * Finishes Meta Embedded Signup for a connection: the sessions process
   * swaps the code for the customer's token, links the account to the app
   * and registers the number. Undefined when no answer came in time.
   */
  completeMetaSignup(
    connectionId: string,
    code: string,
    timeoutMs?: number,
  ): Promise<{ ok: true } | { ok: false; error: string } | undefined>;  /** Lists templates for one official Meta connection (never exposes its token). */
  listMetaTemplates(connectionId: string, timeoutMs?: number): Promise<MetaTemplateRecord[] | undefined>;
}

export interface SessionGatewayOptions {
  redis: RedisClient;
  pairingTimeoutMs?: number;
  pollIntervalMs?: number;
}

export function createSessionGateway(options: SessionGatewayOptions): SessionGateway & {
  close(): Promise<void>;
} {
  const { redis } = options;
  const pairingTimeoutMs = options.pairingTimeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const outbound = createOutboundQueue(redis);
  const queue = new Queue<SessionCommand>(QUEUE_NAMES.sessions, {
    connection: redis,
    prefix: QUEUE_PREFIX,
    defaultJobOptions: { ...DEFAULT_JOB_OPTIONS, attempts: 3 },
  });

  const send = async (command: SessionCommand): Promise<void> => {
    await queue.add(command.type, command);
  };

  return {
    start: (connectionId) => send({ type: "start", connectionId }),
    logout: (connectionId) => send({ type: "logout", connectionId }),
    currentQr: (connectionId) => redis.get(sessionKeys.qr(connectionId)),

    async requestPairingCode(connectionId, phoneNumber) {
      const key = sessionKeys.pairingCode(connectionId);
      await redis.del(key);
      await send({ type: "pairing-code", connectionId, phoneNumber });
      const deadline = Date.now() + pairingTimeoutMs;
      while (Date.now() < deadline) {
        // GETDEL: a pairing code is handed out once.
        const code = await redis.getdel(key);
        if (code) return code;
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      return null;
    },

    async requestProfilePicture(connectionId, phoneNumber, timeoutMs = 5_000) {
      const requestId = randomUUID();
      const key = sessionKeys.profilePicture(requestId);
      await send({ type: "profile-picture", connectionId, phoneNumber, requestId });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const answer = await redis.getdel(key);
        if (answer !== null) return answer || null;
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, 250)));
      }
      return undefined;
    },

    dispatchMessage: (messageId) => enqueueOutbound(outbound, messageId),

    async completeMetaSignup(connectionId, code, timeoutMs = 45_000) {
      const requestId = randomUUID();
      const key = sessionKeys.metaSignup(requestId);
      // The code is a short-lived credential: one attempt, and the job is
      // removed from Redis as soon as it ends either way.
      await queue.add("meta-signup", { type: "meta-signup", connectionId, code, requestId },
        { attempts: 1, removeOnComplete: true, removeOnFail: true });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const answer = await redis.getdel(key);
        if (answer === "ok") return { ok: true };
        if (answer?.startsWith("error:")) return { ok: false, error: answer.slice("error:".length) };
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      return undefined;
    },
    async listMetaTemplates(connectionId, timeoutMs = 25_000) {
      const requestId = randomUUID();
      const key = sessionKeys.metaTemplates(requestId);
      await queue.add("meta-templates", { type: "meta-templates", connectionId, requestId },
        { attempts: 1, removeOnComplete: true, removeOnFail: true });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const answer = await redis.getdel(key);
        if (answer) {
          let result: { ok?: boolean; templates?: MetaTemplateRecord[]; error?: string };
          try { result = JSON.parse(answer) as typeof result; }
          catch { throw new Error("Meta template catalog returned an invalid response"); }
          if (result.ok && Array.isArray(result.templates)) return result.templates;
          throw new Error(result.error || "Could not read Meta templates");
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, 250)));
      }
      return undefined;
    },

    close: async () => {
      await Promise.all([queue.close(), outbound.close()]);
    },
  };
}

/**
 * Outbound sends retry for about 10 minutes (a session may be reconnecting);
 * after the last attempt the sessions process marks the message failed.
 */
export const OUTBOUND_ATTEMPTS = 8;

export function createOutboundQueue(redis: RedisClient): Queue<OutboundJob> {
  return new Queue<OutboundJob>(QUEUE_NAMES.outbound, {
    connection: redis,
    prefix: QUEUE_PREFIX,
    defaultJobOptions: {
      ...DEFAULT_JOB_OPTIONS,
      attempts: OUTBOUND_ATTEMPTS,
      backoff: { type: "exponential", delay: 5_000 },
    },
  });
}

export async function enqueueOutbound(queue: Queue<OutboundJob>, messageId: string): Promise<void> {
  await queue.add("send", { messageId }, { jobId: messageId });
}
