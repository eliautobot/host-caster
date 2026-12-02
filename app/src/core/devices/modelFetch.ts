// Your devices: asking another device of the account to call one of its models (the requesting side of a FETCH).
// The link opens (or is reused) for 'models'; the answer comes back as a real Response whose body streams as the
// device sends it (credit is given as the body is read). Failures carry a `code` the routing turns into words
// (core/ai/route.ts): offline, unreachable, not_allowed, not_supported, and the serving side's ERROR codes.
import type { ModelKind } from '../ai/place';
import type { LinkRequest } from '../ai/route';
import { LinkError, type LinkManager } from './link/links';
import type { ReadHandle } from './link/session';

export class ModelFetchError extends Error {
  override name = 'ModelFetchError';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** answers bigger than this are refused here too (the serving side stops at the same limit) */
export const MAX_ANSWER = 50 * 1024 * 1024;
/** credit an answer starts with */
const WINDOW = 1024 * 1024;

const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');

/** One request to a model on device `deviceId` through the link; resolves at the answer's status and headers. */
export async function fetchThroughDevice(
  links: LinkManager,
  deviceId: string,
  provider: { kind: ModelKind; id: string },
  req: LinkRequest,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) throw abortError(signal);
  let link;
  try {
    link = await links.ensure(deviceId, 'models');
  } catch (err) {
    if (err instanceof LinkError) throw new ModelFetchError(err.code === 'not_sharing' ? 'not_allowed' : err.code, err.message);
    throw err;
  }
  if (signal?.aborted) throw abortError(signal);
  if (!link.canFetch) throw new ModelFetchError('not_supported', 'The other device needs a newer Host-Caster');
  if (link.hello?.models === false) throw new ModelFetchError('not_allowed', 'The other device does not share its models');

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const queue: Uint8Array[] = [];
    let ended = false;
    let failed: Error | undefined;
    let received = 0;
    let handle: ReadHandle | undefined;
    const onAbort = () => {
      handle?.cancel();
      const e = abortError(signal!);
      if (!settled) {
        settled = true;
        reject(e);
      } else if (!ended) {
        failed = e;
        flush();
      }
    };
    const done = () => signal?.removeEventListener('abort', onAbort);
    // hands what came to the stream as it is read (pull) and gives the sender credit for it
    const flush = () => {
      if (!stream) return;
      while (queue.length && (stream.desiredSize ?? 1) > 0) {
        const b = queue.shift()!;
        stream.enqueue(b);
        handle?.consumed(b.length);
      }
      if (!queue.length && failed) {
        stream.error(failed);
        stream = undefined;
      } else if (!queue.length && ended) {
        stream.close();
        stream = undefined;
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    handle = link.fetch({ provider, method: req.method, path: req.path, headers: req.headers, window: WINDOW }, req.body, {
      resp(head) {
        if (settled) return;
        settled = true;
        const noBody = head.status === 204 || head.status === 205 || head.status === 304;
        const body = noBody
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start(c) {
                  stream = c;
                },
                pull() {
                  flush();
                },
                cancel() {
                  handle?.cancel();
                  done();
                },
              },
              { highWaterMark: 4 },
            );
        try {
          resolve(new Response(body, { status: head.status, headers: head.headers }));
        } catch (err) {
          reject(err);
        }
      },
      data(bytes) {
        received += bytes.length;
        if (received > MAX_ANSWER) {
          handle?.cancel();
          failed = new ModelFetchError('too_large', 'The answer is too large');
          done();
          return flush();
        }
        queue.push(bytes.slice());
        flush();
      },
      end() {
        ended = true;
        done();
        flush();
      },
      error(code, message) {
        done();
        const e = new ModelFetchError(code === 'link_lost' ? 'unreachable' : code, message);
        if (!settled) {
          settled = true;
          return reject(e);
        }
        failed = e;
        flush();
      },
    });
  });
}
