'use strict';

import moleculer, { Context } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';
import moment from 'moment';
import {
  boundedRows,
  eventsQuery,
  readTransaction,
} from '../api/read-database';
import { eventParams } from '../api/read-params';
import DbConnection from '../mixins/database.mixin';
import { COMMON_DEFAULT_SCOPES, COMMON_FIELDS, COMMON_SCOPES } from '../types';
import { Hydro } from './hydroPowerPlants.service';
const Cron = require('@r2d2bzh/moleculer-cron');

const dayFormat = 'YYYY-MM-DD';
const apiUrl = 'https://pro.meteo.lt/produktai/he-api';

const MAX_RETRIES = 1;

export interface Event {
  id?: string;
  time: Date;
  hydroPowerPlant: any;
  upperBasin: number;
  lowerBasin: number;
  lowerBasinMin: number;
}

@Service({
  name: 'events',
  mixins: [
    DbConnection({
      collection: 'events',
    }),
    Cron,
  ],
  crons: [
    {
      name: 'setEvents',
      cronTime: '*/25 * * * *',
      async onTick() {
        return await this.call('events.setEvents');
      },
      timeZone: 'Europe/Vilnius',
    },
  ],

  settings: {
    fields: {
      id: {
        type: 'string',
        columnType: 'integer',
        primaryKey: true,
        secure: true,
      },
      time: {
        type: 'date',
        columnType: 'datetime',
      },
      hydroPowerPlant: {
        type: 'number',
        columnType: 'integer',
        columnName: 'hydroPowerPlantId',
        populate: 'hydroPowerPlants.resolve',
      },
      upperBasin: 'number',
      lowerBasin: 'number',

      ...COMMON_FIELDS,
    },

    scopes: {
      ...COMMON_SCOPES,
    },

    defaultScopes: [...COMMON_DEFAULT_SCOPES],
  },
})
export default class eventsService extends moleculer.Service {
  @Action({ visibility: 'published' })
  async all(ctx: Context) {
    const { time, id, cap, descending, page } = eventParams(ctx.params);
    const adapter = await this.getAdapter(ctx);
    return readTransaction(adapter.client, async (trx) => {
      const query = eventsQuery(trx, time, descending);
      if (id !== undefined) query.where('hydroPowerPlantId', id);
      if (page) return query.offset(page.offset).limit(page.size);
      return boundedRows(await query.limit(cap + 1), cap);
    });
  }

  @Action({ rest: null, visibility: 'protected', timeout: 0 })
  async setEvents(ctx: Context) {
    const getUrl = (hydroId: string) => {
      const queryString = `?`;
      const param = new URLSearchParams();

      param.append('station', hydroId);
      param.append('date', moment.utc().format(dayFormat)); // UTC data
      param.append('api-key', process.env.API_KEY);
      return apiUrl + queryString + param;
    };

    const hydroPowerPlants: Hydro[] = await ctx.call(
      'hydroPowerPlants.find',
      {}
    );
    await Promise.all(
      hydroPowerPlants.map(async (hydro) => {
        let retryCount = 0;
        let success = false;

        while (retryCount < MAX_RETRIES && !success) {
          try {
            const response = await fetch(getUrl(hydro.hydrostaticId));

            if (!response.ok) {
              throw new Error(`Fetch failed with status: ${response.status}`);
            }

            const events = (await response.json())?.observations?.filter(
              (item: any) =>
                typeof item?.upperWaterLevel === 'number' &&
                typeof item?.lowerWaterLevel === 'number'
            );

            if (Array.isArray(events) && events.length > 0) {
              for (const ev of events) {
                const { observationTime, upperWaterLevel, lowerWaterLevel } =
                  ev;

                const eventTimeUTC = moment.utc(observationTime).toDate();

                const existingEvent: Event = await ctx.call('events.findOne', {
                  query: {
                    hydroPowerPlant: { $eq: hydro.id },
                    time: { $eq: eventTimeUTC },
                  },
                });

                if (!existingEvent) {
                  await this.createEntity(ctx, {
                    hydroPowerPlant: hydro.id,
                    time: eventTimeUTC,
                    upperBasin: upperWaterLevel,
                    lowerBasin: lowerWaterLevel,
                  });
                } else {
                  await this.updateEntity(ctx, {
                    id: existingEvent.id,
                    upperBasin: upperWaterLevel,
                    lowerBasin: lowerWaterLevel,
                  });
                }
              }
            }

            success = true;
          } catch (error) {
            console.error(`Fetch error (retry ${retryCount + 1}):`, error);
            retryCount++;
          }
        }
      })
    );

    return 'ok';
  }
}
