'use strict';

import _ from 'lodash';
import type { ServiceSchema } from 'moleculer';
const DbService = require('@moleculer/database').Service;
const knex = require('../knexfile');
const internal = { rest: null as null, visibility: 'protected' as const };

export default function (opts: any = {}) {
  const adapter: any = {
    type: 'Knex',
    options: {
      knex: { ...knex, acquireConnectionTimeout: 3_000 },
      collection: opts.collection,
    },
  };

  opts = _.defaultsDeep(opts, {
    adapter,
    cache: false,
    rest: false,
    actionVisibility: 'protected',
  });

  const schema: Partial<ServiceSchema> = {
    mixins: [DbService(opts)],

    actions: {
      resolve: { rest: null },
      findOne: {
        ...internal,
        async handler(ctx: any) {
          const result = await this.actions.find({ ...ctx.params, limit: 1 });
          return result[0];
        },
      },
      removeAllEntities: {
        ...internal,
        async handler(ctx: any) {
          return this.clearEntities(ctx);
        },
      },
    },

    methods: {
      filterQueryIds(ids: Array<number>, queryIds?: any) {
        if (!queryIds) return ids;

        queryIds = (Array.isArray(queryIds) ? queryIds : [queryIds]).map(
          (id: any) => parseInt(id)
        );

        return ids.filter((id: number) => queryIds.indexOf(id) >= 0);
      },
    },

    merged(schema: any) {
      if (schema.actions) {
        for (const action in schema.actions) {
          const params = schema.actions[action].additionalParams;
          if (typeof params === 'object') {
            schema.actions[action].params = {
              ...schema.actions[action].params,
              ...params,
            };
          }
        }
      }
    },

    async started() {},
  };

  return schema;
}
