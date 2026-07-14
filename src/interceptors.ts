import {
  errorToResult,
  RequestError,
  type ErrorResponse,
  type MaybePromise,
  type Result,
} from "./jsonrpc.js";

/**
 * Direction of an intercepted call relative to the app that registered the
 * interceptor: `"inbound"` for dispatch of a received request or
 * notification, `"outbound"` for a request or notification the app sends.
 */
export type InterceptorDirection = "inbound" | "outbound";

/**
 * Call observed by an interceptor wrapper.
 *
 * The wire method is pinned: passing a modified call to `next` can rewrite
 * `params`, but cannot reroute the call to a different method or direction.
 */
export interface InterceptorCall<Params = unknown> {
  /**
   * ACP wire method name (e.g. `session/prompt`).
   */
  readonly method: string;
  /**
   * Whether this call is being dispatched to a local handler or sent to the
   * peer.
   */
  readonly direction: InterceptorDirection;
  /**
   * Call params, schema-validated for built-in methods. Rewritten params
   * passed through `next` are re-validated against the method's schema.
   */
  readonly params: Params;
}

/**
 * Continues an intercepted call.
 *
 * Pass the call you received to continue unchanged, or a modified copy
 * (`next({ ...call, params })`) to rewrite what deeper interceptors and the
 * handler see.
 */
export type InterceptorNext<Params, Outcome> = (
  call: InterceptorCall<Params>,
) => Promise<Outcome>;

/**
 * Wrapper around a request, registered via an interceptor.
 *
 * `next(call)` resolves with a JSON-RPC-native `Result` — handler and peer
 * failures arrive as `{ error }` values rather than rejections, so observing
 * and transforming errors needs no try/catch. Return `next`'s outcome to pass
 * through, a different `{ result }` to rewrite (or, without calling `next`,
 * to answer the request without dispatching), or `{ error }` to reject.
 */
export type RequestInterceptor<Params = unknown, Response = unknown> = (
  call: InterceptorCall<Params>,
  next: InterceptorNext<Params, Result<Response>>,
) => MaybePromise<Result<Response>>;

/**
 * Wrapper around a notification, registered via an interceptor.
 *
 * Notifications have no response channel, so there is no outcome: skipping
 * `next(call)` drops the notification and the sender gets no signal.
 */
export type NotificationInterceptor<Params = unknown> = (
  call: InterceptorCall<Params>,
  next: InterceptorNext<Params, void>,
) => MaybePromise<void>;

type AnyRequestInterceptor = RequestInterceptor<unknown, unknown>;
type AnyNotificationInterceptor = NotificationInterceptor<unknown>;

type Registration<Wrapper> = {
  method: string;
  wrapper: Wrapper;
};

/**
 * Wildcard method name that registers a wrapper for every request or
 * notification of that kind, inbound and outbound.
 */
export const WILDCARD_METHOD = "*";

/**
 * Runtime store of interceptor wrappers for one app.
 *
 * Per-method chains compose in registration order (outermost first) and are
 * memoized. Methods the registry has never heard of (no schema spec and no
 * exact registration) share the single wildcard chain, so untrusted method
 * names cannot grow the memo.
 *
 * @internal
 */
export class InterceptorRegistry {
  private requests: Registration<AnyRequestInterceptor>[] = [];
  private notifications: Registration<AnyNotificationInterceptor>[] = [];
  private requestChains = new Map<string, AnyRequestInterceptor[]>();
  private notificationChains = new Map<string, AnyNotificationInterceptor[]>();

  get isEmpty(): boolean {
    return this.requests.length === 0 && this.notifications.length === 0;
  }

  addRequest(method: string, wrapper: AnyRequestInterceptor): void {
    this.requests.push({ method, wrapper });
    this.requestChains.clear();
  }

  addNotification(method: string, wrapper: AnyNotificationInterceptor): void {
    this.notifications.push({ method, wrapper });
    this.notificationChains.clear();
  }

  /**
   * Runs the request chain for `method` around `dispatch`, resolving with the
   * final response or rejecting with the final error.
   *
   * Errors thrown by `dispatch` flow through wrappers as `{ error }` values;
   * if the chain passes such an error through untouched, the original thrown
   * error is re-raised with its identity intact so a pass-through chain is
   * behaviorally invisible.
   */
  async runRequest(
    method: string,
    direction: InterceptorDirection,
    knownMethod: boolean,
    params: unknown,
    revalidate: (params: unknown) => unknown,
    dispatch: (params: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    const chain = this.chainFor(
      this.requests,
      this.requestChains,
      method,
      knownMethod,
    );
    if (chain.length === 0) {
      return dispatch(params);
    }

    const thrownByError = new Map<ErrorResponse, unknown>();

    const invoke = async (
      index: number,
      call: InterceptorCall,
    ): Promise<Result<unknown>> => {
      if (index === chain.length) {
        try {
          return { result: await dispatch(call.params) };
        } catch (error) {
          const outcome = errorToResult<unknown>(error);
          if ("error" in outcome) {
            thrownByError.set(outcome.error, error);
          }
          return outcome;
        }
      }

      const wrapper = chain[index];
      const next: InterceptorNext<unknown, Result<unknown>> = (nextCall) =>
        invoke(
          index + 1,
          this.forward(method, direction, call, nextCall, revalidate),
        );

      try {
        return await wrapper(call, next);
      } catch (error) {
        return errorToResult(error);
      }
    };

    const outcome = await invoke(0, { method, direction, params });
    if ("error" in outcome) {
      if (thrownByError.has(outcome.error)) {
        throw thrownByError.get(outcome.error);
      }
      throw new RequestError(
        outcome.error.code,
        outcome.error.message,
        outcome.error.data,
      );
    }
    return outcome.result;
  }

  /**
   * Runs the notification chain for `method` around `dispatch`.
   *
   * Wrappers that skip `next` drop the notification. Throws propagate exactly
   * as a throwing notification handler would.
   */
  async runNotification(
    method: string,
    direction: InterceptorDirection,
    knownMethod: boolean,
    params: unknown,
    revalidate: (params: unknown) => unknown,
    dispatch: (params: unknown) => Promise<void>,
  ): Promise<void> {
    const chain = this.chainFor(
      this.notifications,
      this.notificationChains,
      method,
      knownMethod,
    );
    if (chain.length === 0) {
      return dispatch(params);
    }

    const invoke = async (
      index: number,
      call: InterceptorCall,
    ): Promise<void> => {
      if (index === chain.length) {
        return dispatch(call.params);
      }

      const next: InterceptorNext<unknown, void> = (nextCall) =>
        invoke(
          index + 1,
          this.forward(method, direction, call, nextCall, revalidate),
        );
      await chain[index](call, next);
    };

    return invoke(0, { method, direction, params });
  }

  /**
   * Pins the wire method and direction on a forwarded call, re-validating
   * params when the wrapper passed a rewritten copy.
   */
  private forward(
    method: string,
    direction: InterceptorDirection,
    received: InterceptorCall,
    forwarded: InterceptorCall,
    revalidate: (params: unknown) => unknown,
  ): InterceptorCall {
    if (forwarded === received) {
      return received;
    }
    return {
      method,
      direction,
      params:
        forwarded.params === received.params
          ? received.params
          : revalidate(forwarded.params),
    };
  }

  private chainFor<Wrapper>(
    registrations: Registration<Wrapper>[],
    memo: Map<string, Wrapper[]>,
    method: string,
    knownMethod: boolean,
  ): Wrapper[] {
    const key =
      knownMethod ||
      registrations.some((registration) => registration.method === method)
        ? method
        : WILDCARD_METHOD;

    let chain = memo.get(key);
    if (!chain) {
      chain = registrations
        .filter(
          (registration) =>
            registration.method === WILDCARD_METHOD ||
            registration.method === key,
        )
        .map((registration) => registration.wrapper);
      memo.set(key, chain);
    }
    return chain;
  }
}
