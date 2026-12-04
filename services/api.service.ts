import { IncomingMessage, STATUS_CODES, ServerResponse } from 'http';
import pick from 'lodash/pick';
import moleculer, { ActionSchema, Context, Errors } from 'moleculer';
import { Action, Method, Service } from 'moleculer-decorators';
import ApiGateway from 'moleculer-web';
import { ReadError } from '../api/read-params';
import { streamReadArray } from '../api/read-response';
import { RequestMessage } from '../types';

export interface UserAuthMeta {
  user: any;
  app: any;
  authToken: string;
  authUser: any;
}

const aliases = {
  'GET /ping': 'api.ping',
  'GET /hydroPowerPlants/map': 'hydroPowerPlants.getHydroPowerPlants',
  'GET /hydroPowerPlants/table': 'hydroPowerPlants.getHydroPowerTable',
  'GET /hydroPowerPlants/uetk/:id': 'hydroPowerPlants.getHydroPowerPlant',
  'GET /hydroPowerPlants/:id': 'hydroPowerPlants.getPlant',
  'GET /events/all': 'events.all',
};

const internal: ActionSchema = { rest: null, visibility: 'protected' };
const MAX_IN_FLIGHT = 2;
const RESPONSE_DEADLINE_MS = 25_000;

function sendReadError(
  req: IncomingMessage,
  res: ServerResponse,
  error: {
    code?: string | number;
    status?: number;
    name?: string;
    message?: string;
  }
) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  let code = typeof error?.code === 'number' ? error.code : error?.status;
  if (error?.code === '57014' || error?.name === 'KnexTimeoutError') code = 504;
  if (!Number.isInteger(code) || code < 400 || code > 599) code = 500;
  const message =
    error instanceof ReadError
      ? error.message
      : STATUS_CODES[code] || 'Request failed';
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(
    req.method === 'HEAD' ? undefined : JSON.stringify({ code, message })
  );
}

@Service({
  name: 'api',
  mixins: [ApiGateway],
  actions: {
    rest: { rest: null },
    addRoute: internal,
    removeRoute: internal,
    listAliases: internal,
  },
  settings: {
    port: process.env.PORT || 3000,
    path: '/hidro',
    qsOptions: {
      plainObjects: true,
      decoder(
        value: string,
        _decoder: unknown,
        _charset: string,
        kind: string
      ) {
        let decoded: string;
        try {
          decoded = decodeURIComponent(value.replace(/\+/g, ' '));
        } catch {
          throw new ReadError('Invalid URL query encoding');
        }
        if (
          kind === 'key' &&
          /(?:^|\[)(?:__proto__|constructor|prototype)(?:\]|$)/.test(decoded)
        ) {
          throw new ReadError('Invalid request parameters');
        }
        return decoded;
      },
    },
    routes: [
      {
        path: '/api',
        aliases,
        whitelist: Object.values(aliases),
        autoAliases: false,
        mappingPolicy: 'restrict',
        bodyParsers: false,
        callOptions: { timeout: 0 },
        onBeforeCall(
          _ctx: Context,
          _route: unknown,
          req: IncomingMessage & { query: object }
        ) {
          // Moleculer Web may look up a GET alias for an OPTIONS request.
          if (req.method !== 'GET') throw new ReadError('Not Found', 404);
          if (Object.prototype.hasOwnProperty.call(req.query, 'id')) {
            throw new ReadError('The plant ID must be in the path');
          }
          if (
            req.headers['transfer-encoding'] ||
            Number(req.headers['content-length'])
          ) {
            throw new ReadError('GET requests do not accept a body');
          }
        },
        onAfterCall(
          ctx: Context<unknown, { $responseType?: string }>,
          _route: unknown,
          req: RequestMessage,
          res: ServerResponse,
          data: Record<string, unknown>[]
        ) {
          const map = req.$action.name === aliases['GET /hydroPowerPlants/map'];
          if (!map && req.$action.name !== aliases['GET /events/all'])
            return data;
          const stream = streamReadArray(data, map);
          ctx.meta.$responseType = 'application/json; charset=utf-8';
          stream.once('error', () => res.destroy());
          if (res.destroyed) stream.destroy();
          else res.once('close', () => stream.destroy());
          return stream;
        },
      },
    ],
    onError: sendReadError,
    log4XXResponses: false,
    logRequestParams: null,
    logResponseData: null,
    assets: { folder: 'public', options: {} },
  },
})
export default class ApiService extends moleculer.Service {
  private activeReads = 0;
  private activeHeavyReads = 0;

  @Method
  parseQueryString(req: IncomingMessage) {
    const offset = req.url.indexOf('?');
    if (offset >= 0) {
      const query = req.url.slice(offset + 1);
      if (query.length > 8_192 || query.split('&').length > 32) {
        throw new ReadError('URL query exceeds the size limit', 414);
      }
    }
    return ApiGateway.methods.parseQueryString.call(this, req);
  }

  @Method
  async callAction(
    route: unknown,
    action: string,
    req: IncomingMessage,
    res: ServerResponse,
    params: unknown
  ) {
    const call = () =>
      ApiGateway.methods.callAction.call(this, route, action, req, res, params);
    if (action === 'api.ping') return call();
    const heavy =
      action === aliases['GET /hydroPowerPlants/map'] ||
      action === aliases['GET /events/all'];
    if (
      this.activeReads >= MAX_IN_FLIGHT ||
      (heavy && this.activeHeavyReads >= 1)
    ) {
      throw new ReadError('Too many concurrent reads', 503);
    }
    this.activeReads++;
    if (heavy) this.activeHeavyReads++;
    const timer = setTimeout(() => res.destroy(), RESPONSE_DEADLINE_MS);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      res.removeListener('finish', release);
      res.removeListener('close', release);
      this.activeReads--;
      if (heavy) this.activeHeavyReads--;
    };
    try {
      // Hold the slot while the action runs, including after client disconnect.
      const result = await call();
      if (res.writableFinished || res.destroyed) release();
      else {
        res.once('finish', release);
        res.once('close', release);
      }
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  @Method
  async rejectAuth(
    ctx: Context<Record<string, unknown>, UserAuthMeta>,
    error: Errors.MoleculerError
  ): Promise<unknown> {
    if (ctx.meta.user) {
      const context = pick(
        ctx,
        'nodeID',
        'id',
        'event',
        'eventName',
        'eventType',
        'eventGroups',
        'parentID',
        'requestID',
        'caller',
        'params',
        'meta',
        'locals'
      );
      const action = pick(ctx.action, 'rawName', 'name', 'params', 'rest');
      const logInfo = {
        action: 'AUTH_FAILURE',
        details: {
          error,
          context,
          action,
          meta: ctx.meta,
        },
      };
      this.logger.error(logInfo);
    }
    return Promise.reject(error);
  }

  @Method
  async authenticate(
    ctx: Context<Record<string, unknown>, UserAuthMeta>,
    route: any,
    req: RequestMessage
  ): Promise<unknown> {
    const auth = req.headers.authorization;

    if (auth) {
      const type = auth.split(' ')[0];
      let token: string | undefined;
      if (type === 'Token' || type === 'Bearer') {
        token = auth.split(' ')[1];
      }

      if (token) {
        try {
          let authUser, user, app;

          const cacheKey = `authenticate:${token}`;
          const cached = await this.broker.cacher.get(cacheKey);
          if (cached) {
            authUser = cached.authUser;
            user = cached.user;
            app = cached.app;
          }

          if (!authUser || !user || !app) {
            authUser = await ctx.call('auth.users.resolveToken', null, {
              meta: { authToken: token },
            });

            user = await ctx.call(
              'users.findOrCreate',
              { authUser: authUser },
              { meta: { authToken: token } }
            );
            app = await ctx.call('auth.apps.resolveToken');

            this.broker.cacher.set(cacheKey, { authUser, user, app }, 60 * 30);
          }

          if (user && user.id) {
            ctx.meta.authUser = authUser;
            ctx.meta.authToken = token;
            ctx.meta.app = app;

            return Promise.resolve(user);
          }
        } catch (e) {
          return this.rejectAuth(
            ctx,
            new ApiGateway.Errors.UnAuthorizedError(
              ApiGateway.Errors.ERR_INVALID_TOKEN,
              null
            )
          );
        }
      }

      return this.rejectAuth(
        ctx,
        new ApiGateway.Errors.UnAuthorizedError(
          ApiGateway.Errors.ERR_INVALID_TOKEN,
          null
        )
      );
    }
    return this.rejectAuth(
      ctx,
      new ApiGateway.Errors.UnAuthorizedError(
        ApiGateway.Errors.ERR_NO_TOKEN,
        null
      )
    );
  }

  /**
   * Authorize the request.
   *
   * @param {Context} ctx
   * @param {any} route
   * @param {RequestMessage} req
   * @returns {Promise}
   */
  @Method
  async authorize(
    ctx: Context<Record<string, unknown>, UserAuthMeta>,
    route: any,
    req: RequestMessage
  ): Promise<unknown> {
    const user = ctx.meta.user;

    if (req.$action.auth === false) {
      return Promise.resolve(null);
    }

    if (!user) {
      return this.rejectAuth(
        ctx,
        new ApiGateway.Errors.UnAuthorizedError(
          ApiGateway.Errors.ERR_NO_TOKEN,
          null
        )
      );
    }

    // const atypes = Array.isArray(req.$action.types)
    //   ? req.$action.types
    //   : [req.$action.types];
    // const otypes = Array.isArray(req.$route.opts.types)
    //   ? req.$route.opts.types
    //   : [req.$route.opts.types];

    // const alltypes = [...atypes, ...otypes].filter(Boolean);
    // const types = [...new Set(alltypes)];
    // const valid = await ctx.call<boolean, { types: UserType[] }>(
    //   'users.validateType',
    //   { types }
    // );

    // if (!valid) {
    //   return this.rejectAuth(
    //     ctx,
    //     new ApiGateway.Errors.UnAuthorizedError(
    //       ApiGateway.Errors.ERR_INVALID_TOKEN,
    //       null
    //     )
    //   );
    // }

    return Promise.resolve(ctx);
  }

  @Action({ params: { $$strict: true } })
  ping() {
    return {
      timestamp: Date.now(),
    };
  }
}
