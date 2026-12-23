import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class SpindleSocketError extends Schema.TaggedError<SpindleSocketError>()(
  "SpindleSocketError",
  { detail: Schema.String },
) {}

/** How a log subscription ended. */
export interface SpindleSocketEnd {
  /** The WebSocket close code; 1006 when the connection dropped or was never made. */
  readonly code: number;
  /** Whether the server accepted the subscription at all. */
  readonly opened: boolean;
  /** `onFrame` asked to stop before the server closed. */
  readonly stopped: boolean;
}

/** A spindle's log subscription, behind an interface so tests need no socket. */
export class SpindleSocket extends Context.Service<
  SpindleSocket,
  {
    /**
     * Opens `url` and hands each binary frame to `onFrame` until the server closes or `onFrame`
     * answers false. Interrupting it closes the socket.
     */
    readonly read: (
      url: string,
      onFrame: (frame: Uint8Array) => boolean,
    ) => Effect.Effect<SpindleSocketEnd, SpindleSocketError>;
  }
>()("@t3tools/source-control-tangled/server/spindleLogs/SpindleSocket") {}

export const layer = Layer.succeed(
  SpindleSocket,
  SpindleSocket.of({
    read: Effect.fn("SpindleSocket.read")((url: string, onFrame: (frame: Uint8Array) => boolean) =>
      Effect.callback<SpindleSocketEnd, SpindleSocketError>((resume) => {
        let socket: WebSocket;
        try {
          socket = new WebSocket(url);
        } catch {
          resume(Effect.fail(new SpindleSocketError({ detail: "The log address was refused." })));
          return;
        }
        socket.binaryType = "arraybuffer";
        let opened = false;
        let done = false;
        const finish = (end: SpindleSocketEnd) => {
          if (done) return;
          done = true;
          resume(Effect.succeed(end));
        };
        socket.addEventListener("open", () => {
          opened = true;
        });
        socket.addEventListener("message", (event) => {
          if (done || !(event.data instanceof ArrayBuffer)) return;
          if (onFrame(new Uint8Array(event.data))) return;
          socket.close(1000);
          finish({ code: 1000, opened, stopped: true });
        });
        // An error is always followed by a close, which says how it ended.
        socket.addEventListener("close", (event) =>
          finish({ code: event.code, opened, stopped: false }),
        );
        return Effect.sync(() => {
          done = true;
          socket.close();
        });
      }),
    ),
  }),
);

class CborUnreadable extends Schema.TaggedError<CborUnreadable>()("CborUnreadable", {}) {}

const utf8 = new TextDecoder("utf-8");

function halfFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction === 0 ? sign * Infinity : Number.NaN;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/**
 * One CBOR value from `bytes` at `at`, as atproto's event streams write them: definite lengths
 * only. Tags are read through to the value they wrap. Returns the value and where the next begins.
 */
export function decodeCbor(bytes: Uint8Array, at = 0): readonly [unknown, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = (offset: number, depth: number): readonly [unknown, number] => {
    if (depth > 64 || offset >= bytes.length) throw new CborUnreadable();
    const initial = bytes[offset]!;
    const major = initial >> 5;
    const info = initial & 0x1f;
    let next = offset + 1;
    const need = (count: number) => {
      if (next + count > bytes.length) throw new CborUnreadable();
    };
    if (major === 7) {
      switch (info) {
        case 20:
          return [false, next];
        case 21:
          return [true, next];
        case 22:
        case 23:
          return [null, next];
        case 25:
          need(2);
          return [halfFloat(view.getUint16(next)), next + 2];
        case 26:
          need(4);
          return [view.getFloat32(next), next + 4];
        case 27:
          need(8);
          return [view.getFloat64(next), next + 8];
        default:
          if (info < 20) return [info, next];
          throw new CborUnreadable();
      }
    }
    let length: number;
    if (info < 24) length = info;
    else if (info === 24) {
      need(1);
      length = bytes[next]!;
      next += 1;
    } else if (info === 25) {
      need(2);
      length = view.getUint16(next);
      next += 2;
    } else if (info === 26) {
      need(4);
      length = view.getUint32(next);
      next += 4;
    } else if (info === 27) {
      need(8);
      length = Number(view.getBigUint64(next));
      next += 8;
    } else throw new CborUnreadable();
    switch (major) {
      case 0:
        return [length, next];
      case 1:
        return [-1 - length, next];
      case 2:
        need(length);
        return [bytes.subarray(next, next + length), next + length];
      case 3:
        need(length);
        return [utf8.decode(bytes.subarray(next, next + length)), next + length];
      case 4: {
        const items: Array<unknown> = [];
        for (let index = 0; index < length; index++) {
          const [item, after] = read(next, depth + 1);
          items.push(item);
          next = after;
        }
        return [items, next];
      }
      case 5: {
        const map: Record<string, unknown> = {};
        for (let index = 0; index < length; index++) {
          const [key, afterKey] = read(next, depth + 1);
          const [value, afterValue] = read(afterKey, depth + 1);
          if (typeof key === "string") map[key] = value;
          next = afterValue;
        }
        return [map, next];
      }
      default:
        // A tag: its value stands for it.
        return read(next, depth + 1);
    }
  };
  return read(at, 0);
}

export type SpindleLogFrame =
  | {
      readonly type: "data";
      readonly content: string;
    }
  | {
      readonly type: "control";
      readonly content: string;
      readonly command: string | null;
      readonly status: string | null;
      readonly outcome: string | null;
    }
  | { readonly type: "error"; readonly error: string }
  | { readonly type: "other" };

const text = (value: unknown) => (typeof value === "string" ? value : null);
const isMap = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A frame of `subscribePipelineLogs`: a header `{t, op}` then its body. Null when unreadable. */
export function parseLogFrame(frame: Uint8Array): SpindleLogFrame | null {
  try {
    const [header, at] = decodeCbor(frame);
    if (!isMap(header)) return null;
    const [body] = decodeCbor(frame, at);
    if (!isMap(body)) return null;
    if (header.op === -1) return { type: "error", error: text(body.error) ?? "error" };
    if (header.op !== 1) return { type: "other" };
    if (header.t === "#data") return { type: "data", content: text(body.content) ?? "" };
    if (header.t === "#control")
      return {
        type: "control",
        content: text(body.content) ?? "",
        command: text(body.command),
        status: text(body.status),
        outcome: text(body.outcome),
      };
    return { type: "other" };
  } catch {
    // Bytes from the network: a frame that does not read is skipped, whatever broke.
    return null;
  }
}

/** A step's name for a heading: its own, else its command's first line. */
const stepName = (frame: Extract<SpindleLogFrame, { type: "control" }>) =>
  frame.content.trim() ||
  frame.command
    ?.split("\n")
    .find((line) => line.trim() !== "")
    ?.trim() ||
  "step";

/**
 * The log as text: output as written, each step opened by a `==> name` line and a failed one
 * closed by `==> name failed`, so the tail reads in steps.
 */
export function renderLogFrame(frame: SpindleLogFrame, endsInNewline: boolean): string | null {
  const line = (text: string) => `${endsInNewline ? "" : "\n"}${text}\n`;
  switch (frame.type) {
    case "data":
      return frame.content;
    case "control":
      if (frame.status === "start") return line(`==> ${stepName(frame)}`);
      if (frame.status === "end" && frame.outcome === "failed")
        return line(`==> ${stepName(frame)} failed`);
      return null;
    default:
      return null;
  }
}
